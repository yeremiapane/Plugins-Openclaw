package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"
)

// Limits for one uploaded skill package. They are enforced on the bytes actually read,
// never on sizes an archive declares about itself.
const (
	maxPackageUpload    = 64 << 20 // the file as sent
	maxPackageUnpacked  = 64 << 20 // everything it contains
	maxPackageFileSize  = 32 << 20 // one file
	maxPackageFiles     = 4000     // files kept
	maxPackageEntries   = 20000    // entries read, including folders and skipped ones
	maxPackagePathLen   = 300      // one path
	maxPackageDepth     = 16       // folders deep
	packageSourcePrefix = "pkg:"   // what the machine is told to download
)

var driveRe = regexp.MustCompile(`^[A-Za-z]:`)

// packageSkipSegments are folders and files that never belong in a skill and only add size.
var packageSkipSegments = map[string]bool{"__MACOSX": true, ".DS_Store": true, "Thumbs.db": true, ".git": true, "node_modules": true}

type packedFile struct {
	name string
	exec bool
	data []byte
}

type packStats struct {
	Files        int `json:"files"`
	Bytes        int `json:"bytes"`
	SkippedLinks int `json:"skippedLinks"`
}

// errPackage is a problem with the upload that the admin can fix and should be told about.
type errPackage string

func (e errPackage) Error() string { return string(e) }

// cleanPackagePath turns one archive path into a safe relative path. skip reports an entry that
// is ignored on purpose (junk); an unsafe path is an error, not a skip, so a hostile archive is
// refused whole instead of being quietly trimmed.
func cleanPackagePath(raw string) (name string, skip bool, err error) {
	if raw == "" || len(raw) > maxPackagePathLen {
		return "", false, errPackage("an entry has an empty or too long path")
	}
	p := strings.ReplaceAll(raw, "\\", "/")
	for _, r := range p {
		if r < 0x20 || r == 0x7f {
			return "", false, errPackage("an entry path has control characters")
		}
	}
	if strings.HasPrefix(p, "/") || driveRe.MatchString(p) {
		return "", false, errPackage("an entry has an absolute path")
	}
	var parts []string
	for _, seg := range strings.Split(p, "/") {
		switch seg {
		case "", ".":
			continue
		case "..":
			return "", false, errPackage("an entry path climbs out of the folder (..)")
		}
		if packageSkipSegments[seg] {
			return "", true, nil
		}
		parts = append(parts, seg)
	}
	if len(parts) == 0 {
		return "", true, nil
	}
	if len(parts) > maxPackageDepth {
		return "", false, errPackage("an entry is nested too deep")
	}
	return strings.Join(parts, "/"), false, nil
}

// packCollector gathers the regular files of an archive under the limits above.
type packCollector struct {
	files   map[string]packedFile // keyed by lower-case path: a case-insensitive disk must not see two
	total   int
	entries int
	links   int
}

func (c *packCollector) entry() error {
	c.entries++
	if c.entries > maxPackageEntries {
		return errPackage("the archive has too many entries")
	}
	return nil
}

func (c *packCollector) add(rawName string, exec bool, r io.Reader) error {
	name, skip, err := cleanPackagePath(rawName)
	if err != nil {
		return err
	}
	if skip {
		return nil
	}
	if len(c.files) >= maxPackageFiles {
		return errPackage(fmt.Sprintf("the archive has more than %d files", maxPackageFiles))
	}
	key := strings.ToLower(name)
	if _, dup := c.files[key]; dup {
		return errPackage("the archive lists the same file twice: " + name)
	}
	room := int64(maxPackageUnpacked - c.total)
	limit := int64(maxPackageFileSize)
	if room < limit {
		limit = room
	}
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return errPackage("the archive is damaged")
	}
	if int64(len(data)) > limit {
		return errPackage("the archive is too large once unpacked (limit 64 MB, 32 MB per file)")
	}
	c.total += len(data)
	c.files[key] = packedFile{name: name, exec: exec, data: data}
	return nil
}

func (c *packCollector) fromTar(r io.Reader) error {
	tr := tar.NewReader(r)
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return errPackage("the tar archive is damaged")
		}
		if err := c.entry(); err != nil {
			return err
		}
		switch h.Typeflag {
		case tar.TypeReg, tar.TypeRegA:
			if err := c.add(h.Name, h.Mode&0o111 != 0, tr); err != nil {
				return err
			}
		case tar.TypeDir:
		case tar.TypeSymlink, tar.TypeLink:
			c.links++ // dropped: a link could point outside the skill
		default:
			c.links++ // devices, fifos and the like are dropped too
		}
	}
}

func (c *packCollector) fromZip(data []byte) error {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return errPackage("the zip file is damaged")
	}
	for _, f := range zr.File {
		if err := c.entry(); err != nil {
			return err
		}
		if f.FileInfo().IsDir() {
			continue
		}
		if f.Flags&0x1 != 0 {
			return errPackage("password-protected zip files are not supported")
		}
		if f.Mode()&fs.ModeSymlink != 0 || !f.Mode().IsRegular() {
			c.links++
			continue
		}
		if f.UncompressedSize64 > maxPackageFileSize {
			return errPackage("the archive is too large once unpacked (limit 64 MB, 32 MB per file)")
		}
		rc, err := f.Open()
		if err != nil {
			return errPackage("the zip file is damaged")
		}
		err = c.add(f.Name, f.Mode()&0o111 != 0, rc)
		_ = rc.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

// normalizePackage reads a zip, tar or tar.gz/tgz (chosen by content, not by name) and returns a
// clean tar.gz holding only regular files with safe relative paths. RAR and 7z are refused with
// a hint: they need external programs, which would widen what a hostile file can reach.
func normalizePackage(data []byte) ([]byte, packStats, error) {
	var st packStats
	c := &packCollector{files: map[string]packedFile{}}
	switch {
	case bytes.HasPrefix(data, []byte("Rar!")):
		return nil, st, errPackage("RAR files are not supported; convert it to .zip or .tgz first")
	case bytes.HasPrefix(data, []byte("7z\xbc\xaf\x27\x1c")):
		return nil, st, errPackage("7z files are not supported; convert it to .zip or .tgz first")
	case bytes.HasPrefix(data, []byte("PK\x03\x04")), bytes.HasPrefix(data, []byte("PK\x05\x06")):
		if err := c.fromZip(data); err != nil {
			return nil, st, err
		}
	case bytes.HasPrefix(data, []byte{0x1f, 0x8b}):
		zr, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return nil, st, errPackage("the gzip file is damaged")
		}
		// The decompressed stream is capped as a whole, so a small file cannot expand without bound.
		if err := c.fromTar(io.LimitReader(zr, maxPackageUnpacked+(8<<20))); err != nil {
			return nil, st, err
		}
	case len(data) > 262 && string(data[257:262]) == "ustar":
		if err := c.fromTar(bytes.NewReader(data)); err != nil {
			return nil, st, err
		}
	default:
		return nil, st, errPackage("not a zip, tar or tgz file")
	}
	if len(c.files) == 0 {
		return nil, st, errPackage("the archive holds no files")
	}
	names := make([]string, 0, len(c.files))
	for k := range c.files {
		names = append(names, k)
	}
	sort.Strings(names)
	var out bytes.Buffer
	gw := gzip.NewWriter(&out)
	tw := tar.NewWriter(gw)
	fixed := time.Unix(0, 0).UTC()
	for _, k := range names {
		f := c.files[k]
		mode := int64(0o644)
		if f.exec {
			mode = 0o755
		}
		if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: f.name, Mode: mode, Size: int64(len(f.data)), ModTime: fixed, Format: tar.FormatPAX}); err != nil {
			return nil, st, errPackage("could not repack the archive")
		}
		if _, err := tw.Write(f.data); err != nil {
			return nil, st, errPackage("could not repack the archive")
		}
		st.Bytes += len(f.data)
	}
	if err := tw.Close(); err != nil {
		return nil, st, errPackage("could not repack the archive")
	}
	if err := gw.Close(); err != nil {
		return nil, st, errPackage("could not repack the archive")
	}
	st.Files = len(names)
	st.SkippedLinks = c.links
	return out.Bytes(), st, nil
}

// mountSkillPackages registers the archive upload. It is admin-only like installing, and it
// needs the signing key because the install that follows does.
func (s *server) mountSkillPackages(mux *http.ServeMux) {
	if s.signer == nil {
		return
	}
	mux.HandleFunc("POST /api/hub/skill-packages", s.requireSession(s.handleSkillPackageUpload))
}

func (s *server) handleSkillPackageUpload(w http.ResponseWriter, r *http.Request) {
	hold := s.openWrite(w, r)
	if hold == nil {
		return
	}
	defer hold.refund()
	// A large upload over a slow link needs longer than the server's default read window.
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Now().Add(5 * time.Minute))
	_ = rc.SetWriteDeadline(time.Now().Add(6 * time.Minute))
	r.Body = http.MaxBytesReader(w, r.Body, maxPackageUpload)
	data, err := io.ReadAll(r.Body)
	if err != nil {
		problem(w, http.StatusRequestEntityTooLarge, "the file is too large (limit 64 MB)")
		return
	}
	tgz, st, err := normalizePackage(data)
	if err != nil {
		var pe errPackage
		if errors.As(err, &pe) {
			problem(w, http.StatusBadRequest, pe.Error())
			return
		}
		problem(w, http.StatusInternalServerError, "could not read the archive")
		return
	}
	hold.keep()
	u := *s.hubBase
	u.Path = "/v1/skill-packages"
	hreq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, u.String(), bytes.NewReader(tgz))
	if err != nil {
		problem(w, http.StatusInternalServerError, "request error")
		return
	}
	hreq.Header.Set("Authorization", "Bearer "+s.cfg.HubToken)
	hreq.Header.Set("Content-Type", "application/gzip")
	hreq.Header.Set("Accept", "application/json")
	// The shared Hub client has a short total timeout meant for small JSON calls.
	client := &http.Client{Transport: s.hub.Transport, CheckRedirect: s.hub.CheckRedirect, Timeout: 3 * time.Minute}
	resp, err := client.Do(hreq)
	if err != nil {
		problem(w, http.StatusBadGateway, "hub unreachable")
		return
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxHubBody+1))
	if err != nil || len(body) > maxHubBody {
		problem(w, http.StatusBadGateway, "hub response unusable")
		return
	}
	slog.Info("dashboard skill package", "user", currentUser(r).Name, "files", st.Files, "bytes", st.Bytes, "status", resp.StatusCode)
	switch resp.StatusCode {
	case http.StatusOK:
		var hub struct {
			ID        string `json:"id"`
			Size      int64  `json:"size"`
			ExpiresAt string `json:"expiresAt"`
		}
		if json.Unmarshal(body, &hub) != nil || hub.ID == "" {
			problem(w, http.StatusBadGateway, "hub response unusable")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"source": packageSourcePrefix + hub.ID, "id": hub.ID, "files": st.Files, "bytes": st.Bytes,
			"packed": hub.Size, "skippedLinks": st.SkippedLinks, "expiresAt": hub.ExpiresAt,
		})
	case http.StatusRequestEntityTooLarge:
		problem(w, http.StatusBadRequest, "the package is too large once packed (limit 25 MB); remove large files")
	case http.StatusNotFound, http.StatusServiceUnavailable:
		problem(w, http.StatusBadGateway, "this Hub does not accept uploaded packages; update the Hub")
	default:
		problem(w, http.StatusBadGateway, "hub error")
	}
}
