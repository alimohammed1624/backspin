FROM alpine/git:latest AS sdk
RUN git clone -q --depth 1 --branch v0.66.0 --filter=blob:none --sparse https://github.com/navidrome/navidrome.git /navidrome \
  && cd /navidrome && git sparse-checkout set plugins/pdk/go

FROM tinygo/tinygo:0.45.0 AS build
USER root
WORKDIR /src
COPY --from=sdk /navidrome/plugins/pdk/go /sdk
COPY go.mod *.go manifest.json ./
RUN go mod edit -replace github.com/navidrome/navidrome/plugins/pdk/go=/sdk && go mod tidy
RUN tinygo build -target wasip1 -buildmode=c-shared -no-debug -o plugin.wasm .

FROM alpine:3 AS zip
RUN apk add --no-cache zip
COPY --from=build /src/plugin.wasm /src/manifest.json /out/
RUN cd /out && zip -q -j backspin.ndp manifest.json plugin.wasm

FROM scratch AS package
COPY --from=zip /out/backspin.ndp /
