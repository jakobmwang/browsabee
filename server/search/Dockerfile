# llama.cpp's server at the commit wllama 4.0.0 is built from (tag b12637), so its vectors match the page's.
FROM python:3.14-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends cmake g++ make curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSL https://github.com/ggml-org/llama.cpp/archive/0b51bb2fed322bc884f96f98db340e2b0f6ea176.tar.gz \
  | tar xz --strip-components=1
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DLLAMA_CURL=OFF -DLLAMA_OPENSSL=OFF -DGGML_OPENMP=OFF \
    -DGGML_NATIVE=OFF -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON -DBUILD_SHARED_LIBS=ON \
    -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_SERVER=ON \
 && cmake --build build --target llama-server -j3 \
 && mkdir -p /out && cp -a build/bin/* /out/ && find build -name "*.so*" -exec cp -a {} /out/ \;

FROM python:3.14-slim
COPY --from=build /out /opt/llama
ENV LD_LIBRARY_PATH=/opt/llama
ENTRYPOINT ["/opt/llama/llama-server"]
