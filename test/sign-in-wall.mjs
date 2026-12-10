// A Nitter instance with a password on it, for the Safari UI test (scripts/safari-test starts it).
// A page load gets 401 with WWW-Authenticate. Anything else, such as Sidedoor's health check, gets a
// working page, the way a bot check in front of a password hides it from the check.
// Prints the origin it serves.
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) =>
    req.headers.get("sec-fetch-mode") === "navigate"
      ? new Response("Authorization required", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="Authorization required"' },
        })
      : new Response("<title>Nitter</title>", { headers: { "content-type": "text/html" } }),
});
console.log(server.url.origin);
