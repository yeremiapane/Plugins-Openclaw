// Free-port allocation for ephemeral Postgres/Hub instances bound to 127.0.0.1 only.
import { createServer } from "node:net";
export async function findFreeTcpPort() {
    return await new Promise((resolve, reject) => {
        const srv = createServer();
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => {
            const addr = srv.address();
            if (addr === null || typeof addr === "string") {
                srv.close();
                reject(new Error("findFreeTcpPort: unexpected address"));
                return;
            }
            const port = addr.port;
            srv.close(() => resolve(port));
        });
    });
}
//# sourceMappingURL=net.js.map