# Hosting

## Recommended VPS

A small Linux VPS is normally sufficient for the control bot and relay processes.

Suggested starting point:
- 2 vCPU
- 4 GB RAM
- 20+ GB SSD
- stable network
- Linux distribution supported by Docker

The actual load depends on how many relay voice connections and music streams are active.

## Windows

A Windows PC can host it during events. It must stay online and connected to the internet.

Install:
- Node.js 20+
- FFmpeg
- the package

Run:
  npm start

## Docker

Install Docker and Docker Compose.

Then:
  cp .env.example .env
  nano .env
  docker compose up -d --build

Logs:
  docker compose logs -f

Stop:
  docker compose down

## Health check

The application exposes:
  http://HOST:8787/

It returns:
  Shotcaller OK

Do not expose bot tokens or .env through a web server.

## Control API exposure (security)

The control API (`CONTROL_API_KEY`) is plain HTTP on the health port. It authenticates the calling server
with one shared bearer key, compared in constant time; an address with 20 failed attempts within 60 s
is refused (HTTP 429) for 60 s.

- `BIND_ADDRESS` (optional) selects the listening interface. Unset keeps the default: all interfaces.
  With `network_mode: host` that includes every host interface, so either set `BIND_ADDRESS` to the
  address GuildHub uses (for example `127.0.0.1` when both run on the same host) or restrict the port with
  a host firewall to the GuildHub server.
- The API has no TLS of its own. Keep it on a private network/loopback, or put a TLS-terminating reverse
  proxy in front of it when traffic crosses an untrusted network.
- Never publish the port to the internet; rotate `CONTROL_API_KEY` if it may have leaked.
