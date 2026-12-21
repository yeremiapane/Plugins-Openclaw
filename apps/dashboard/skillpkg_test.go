package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"io"
	"strings"
	"testing"
)

type entry struct {
	name string
	body string
	mode int64
	typ  byte
	link string
}

func makeTar(t *testing.T, es []entry) []byte {
	t.Helper()
	var b bytes.Buffer
	tw := tar.NewWriter(&b)
	for _, e := range es {
		typ := e.typ
		if typ == 0 {
			typ = tar.TypeReg
		}
		mode := e.mode
		if mode == 0 {
			mode = 0o644
		}
		h := &tar.Header{Name: e.name, Mode: mode, Typeflag: typ, Linkname: e.link}
		if typ == tar.TypeReg {
			h.Size = int64(len(e.body))
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if typ == tar.TypeReg {
			_, _ = tw.Write([]byte(e.body))
		}
	}
	_ = tw.Close()
	return b.Bytes()
}

func makeTgz(t *testing.T, es []entry) []byte {
	t.Helper()
	var b bytes.Buffer
	gw := gzip.NewWriter(&b)
	_, _ = gw.Write(makeTar(t, es))
	_ = gw.Close()
	return b.Bytes()
}

func makeZip(t *testing.T, es []entry) []byte {
	t.Helper()
	var b bytes.Buffer
	zw := zip.NewWriter(&b)
	for _, e := range es {
		w, err := zw.Create(e.name)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte(e.body))
	}
	_ = zw.Close()
	return b.Bytes()
}

// unpack lists the (name -> body) of a normalised package.
func unpack(t *testing.T, tgz []byte) map[string]string {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(tgz))
	if err != nil {
		t.Fatal(err)
	}
	tr := tar.NewReader(zr)
	out := map[string]string{}
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return out
		}
		if err != nil {
			t.Fatal(err)
		}
		if h.Typeflag != tar.TypeReg {
			t.Fatalf("normalised package holds a non-regular entry %q (%c)", h.Name, h.Typeflag)
		}
		b, _ := io.ReadAll(tr)
		out[h.Name] = string(b)
	}
}

var goodEntries = []entry{
	{name: "pack/notes/SKILL.md", body: "---\nname: notes\n---\nhi"},
	{name: "pack/notes/run.sh", body: "echo", mode: 0o755},
	{name: "pack/other/SKILL.md", body: "---\nname: other\n---\n"},
}

func TestNormalizeAcceptsZipTgzAndTar(t *testing.T) {
	for name, data := range map[string][]byte{
		"zip": makeZip(t, goodEntries),
		"tgz": makeTgz(t, goodEntries),
		"tar": makeTar(t, goodEntries),
	} {
		out, st, err := normalizePackage(data)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		files := unpack(t, out)
		if st.Files != 3 || len(files) != 3 || files["pack/notes/SKILL.md"] == "" {
			t.Fatalf("%s: %+v %v", name, st, files)
		}
	}
}

func TestNormalizeKeepsTheExecutableBitOnlyFromTheArchive(t *testing.T) {
	out, _, err := normalizePackage(makeTgz(t, goodEntries))
	if err != nil {
		t.Fatal(err)
	}
	zr, _ := gzip.NewReader(bytes.NewReader(out))
	tr := tar.NewReader(zr)
	modes := map[string]int64{}
	for {
		h, err := tr.Next()
		if err != nil {
			break
		}
		modes[h.Name] = h.Mode
	}
	if modes["pack/notes/run.sh"] != 0o755 || modes["pack/notes/SKILL.md"] != 0o644 {
		t.Fatalf("modes %v", modes)
	}
}

func TestNormalizeRefusesUnsafePaths(t *testing.T) {
	for _, bad := range []string{"../evil/SKILL.md", "a/../../evil", "/etc/passwd", "C:/x/SKILL.md", "c:\\x", "a\\..\\..\\b", "x/\x00y", "a/\nb"} {
		archives := map[string][]byte{"zip": makeZip(t, []entry{{name: "ok/SKILL.md", body: "x"}, {name: bad, body: "x"}})}
		if !strings.ContainsRune(bad, 0) { // the tar writer itself refuses a NUL in a name
			archives["tgz"] = makeTgz(t, []entry{{name: "ok/SKILL.md", body: "x"}, {name: bad, body: "x"}})
		}
		for kind, data := range archives {
			if _, _, err := normalizePackage(data); err == nil {
				t.Errorf("%s accepted unsafe path %q", kind, bad)
			}
		}
	}
}

func TestNormalizeDropsLinksAndCountsThem(t *testing.T) {
	out, st, err := normalizePackage(makeTgz(t, []entry{
		{name: "s/SKILL.md", body: "x"},
		{name: "s/link", typ: tar.TypeSymlink, link: "/etc/passwd"},
		{name: "s/hard", typ: tar.TypeLink, link: "s/SKILL.md"},
		{name: "s/dev", typ: tar.TypeChar},
	}))
	if err != nil {
		t.Fatal(err)
	}
	files := unpack(t, out)
	if len(files) != 1 || st.SkippedLinks != 3 {
		t.Fatalf("files %v stats %+v", files, st)
	}
}

func TestNormalizeSkipsJunkFolders(t *testing.T) {
	out, _, err := normalizePackage(makeZip(t, []entry{
		{name: "s/SKILL.md", body: "x"},
		{name: "__MACOSX/s/._SKILL.md", body: "junk"},
		{name: "s/.DS_Store", body: "junk"},
		{name: "s/.git/config", body: "junk"},
		{name: "s/node_modules/a/index.js", body: "junk"},
	}))
	if err != nil {
		t.Fatal(err)
	}
	if files := unpack(t, out); len(files) != 1 {
		t.Fatalf("junk kept: %v", files)
	}
}

func TestNormalizeRefusesDuplicatesEvenByCase(t *testing.T) {
	for _, es := range [][]entry{
		{{name: "s/SKILL.md", body: "a"}, {name: "s/SKILL.md", body: "b"}},
		{{name: "s/SKILL.md", body: "a"}, {name: "s/skill.md", body: "b"}},
	} {
		if _, _, err := normalizePackage(makeTgz(t, es)); err == nil {
			t.Fatalf("accepted duplicates %v", es)
		}
	}
}

func TestNormalizeRefusesRarAndUnknownAndEmpty(t *testing.T) {
	_, _, err := normalizePackage(append([]byte("Rar!\x1a\x07\x00"), make([]byte, 64)...))
	if err == nil || !strings.Contains(err.Error(), "RAR") {
		t.Fatalf("rar: %v", err)
	}
	if _, _, err := normalizePackage([]byte("7z\xbc\xaf\x27\x1c0000")); err == nil {
		t.Fatal("7z accepted")
	}
	if _, _, err := normalizePackage([]byte("hello, this is not an archive")); err == nil {
		t.Fatal("plain text accepted")
	}
	if _, _, err := normalizePackage(makeTgz(t, []entry{{name: "d/", typ: tar.TypeDir}})); err == nil {
		t.Fatal("archive with no files accepted")
	}
	if _, _, err := normalizePackage(nil); err == nil {
		t.Fatal("empty input accepted")
	}
}

func TestNormalizeStopsADecompressionBomb(t *testing.T) {
	// 80 MB of zeros compresses to ~80 KB: small to send, large to unpack.
	big := strings.Repeat("\x00", 80<<20)
	if _, _, err := normalizePackage(makeTgz(t, []entry{{name: "s/SKILL.md", body: "x"}, {name: "s/big.bin", body: big}})); err == nil {
		t.Fatal("tgz bomb accepted")
	}
	if _, _, err := normalizePackage(makeZip(t, []entry{{name: "s/SKILL.md", body: "x"}, {name: "s/big.bin", body: big}})); err == nil {
		t.Fatal("zip bomb accepted")
	}
	// Many mid-size files that together pass the limit.
	var es []entry
	chunk := strings.Repeat("a", 20<<20)
	for i := 0; i < 5; i++ {
		es = append(es, entry{name: "s/f" + string(rune('a'+i)) + ".bin", body: chunk})
	}
	if _, _, err := normalizePackage(makeTgz(t, es)); err == nil {
		t.Fatal("total over the limit accepted")
	}
}

func TestNormalizeRefusesTooManyFiles(t *testing.T) {
	var es []entry
	for i := 0; i < maxPackageFiles+1; i++ {
		es = append(es, entry{name: "s/f" + strings.Repeat("x", 3) + string(rune('0'+i%10)) + "/" + itoa(i), body: "x"})
	}
	if _, _, err := normalizePackage(makeTgz(t, es)); err == nil {
		t.Fatal("too many files accepted")
	}
}

func itoa(i int) string {
	if i == 0 {
		return "0"
	}
	var b []byte
	for ; i > 0; i /= 10 {
		b = append([]byte{byte('0' + i%10)}, b...)
	}
	return string(b)
}

func TestNormalizeOutputIsDeterministic(t *testing.T) {
	a, _, _ := normalizePackage(makeZip(t, goodEntries))
	b, _, _ := normalizePackage(makeZip(t, goodEntries))
	if !bytes.Equal(a, b) {
		t.Fatal("same input produced different packages")
	}
}

func TestPackageSourceValidation(t *testing.T) {
	id := "skp_01J9ZZZZZZZZZZZZZZZZZZZZZZ"
	for src, want := range map[string]bool{
		"pkg:" + id:                     true,
		"pkg:" + id + "#path=skills/a":  true,
		"pkg:skp_short":                 false,
		"pkg:" + id + "#other=1":        false,
		"pkg:" + id + "#path=a b":       false,
		"pkg:" + id + "#path=":          false,
		"https://example.com/skill.tgz": true,
		"file:///etc/passwd":            false,
	} {
		if got := validSkillSource(src); got != want {
			t.Errorf("%q: got %v want %v", src, got, want)
		}
	}
}
