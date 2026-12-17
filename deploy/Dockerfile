# Build:  docker build -f deploy/Dockerfile -t dropline .
# Run:    docker run -d --name dropline -p 4040:4040 -v dropline-data:/app/data dropline

FROM rust:1-slim AS build
WORKDIR /src

# Cache the dependency build separately from the source.
COPY server/Cargo.toml server/Cargo.lock ./server/
RUN mkdir -p server/src && echo 'fn main() {}' > server/src/main.rs \
    && cd server && cargo build --release && rm -rf src

COPY server ./server
RUN cd server && touch src/main.rs && cargo build --release

FROM debian:stable-slim
WORKDIR /app

RUN useradd --system --uid 10001 dropline && mkdir -p /app/data && chown dropline /app/data

COPY --from=build /src/server/target/release/dropline /app/dropline
COPY public /app/public

USER dropline
EXPOSE 4040
ENV RUST_LOG=info
CMD ["/app/dropline"]
