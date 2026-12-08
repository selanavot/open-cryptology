# The on-upload text extractor (pipeline/text_server.py), run as a Cloudflare Container by the
# open-cryptology-text Worker (worker/wrangler.text.jsonc). Same OS and packages as the scheduled
# job's runner (.github/workflows/text.yml: ubuntu-26.04, poppler-utils tesseract-ocr wamerican),
# so both name the same extractor in docs.extractor. Change both together.
FROM ubuntu:26.04
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 poppler-utils tesseract-ocr wamerican \
    && rm -rf /var/lib/apt/lists/* && pdftotext -v && tesseract --version | head -1
WORKDIR /app
COPY common.py harvest_oai.py harvest_remote.py pdfcheck.py extract_text.py text_server.py ./
RUN useradd --system text && python3 -I -c "import sys; sys.path.insert(0, '/app'); import extract_text; print(extract_text.extractor_name())"
USER text
EXPOSE 8080
CMD ["python3", "-I", "/app/text_server.py", "--port", "8080"]
