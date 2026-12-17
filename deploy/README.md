# Deployment files

| File | Purpose |
|---|---|
| `dropline.service` | systemd unit for running Dropline on a home server or Pi |
| `Dockerfile` | Container image; build from the repository root with `-f deploy/Dockerfile` |

Both expect `public/` to sit next to the binary — Dropline looks for the assets in the
working directory, then one level up.
