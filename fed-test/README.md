# Federation test instances

Two throwaway singletrack instances (`fed1`, `fed2`) to test federation between servers by hand (#1814):
friends across servers, outings, joins, ridden tracks. They run the published images, each with its own database
and secrets, and share one BRouter that reads the main instance's tiles.

```bash
./init.sh https://fed1.example.org https://fed2.example.org   # once: fed1.env, fed2.env (outside git)
docker compose up -d                                          # fed1 → 127.0.0.1:3710, fed2 → 127.0.0.1:3711
docker compose logs -f fed1 fed2
```

- Each URL must be served over HTTPS by your reverse proxy (`client_max_body_size 160m` for videos, see `docs/install.md`).
- Image version: `FED_TAG` (default `latest`; pin it to a published version in `fed-test/.env`, e.g. `FED_TAG=0.13.0`, and bump it after each release; `edge` = latest commit on `main`). Ports: `FED1_PORT`, `FED2_PORT`.
- Some tracks to plan outings with: `docker compose run --rm tools-fed1 npm run sync:osm -- 83`, or import a GPX.
- Start over: `docker compose down && rm -rf data/` (the `.env` files can be kept).
- The automated network round trip lives in `scripts/federation-two-instances.ts`; this folder is for manual tests.
