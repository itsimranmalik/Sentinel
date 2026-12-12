# Sentinel toolbox: the curated, pre-vetted programs the Skill Forge may use.
# Runs with no network access (see docker-compose.yml) on copies of files only.
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 ghostscript qpdf poppler-utils imagemagick pandoc ffmpeg \
      libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
      tesseract-ocr tesseract-ocr-eng fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
# Allow ImageMagick to write PDFs (Debian blocks it by default). Ghostscript still runs with -dSAFER.
RUN sed -i 's#<policy domain="coder" rights="none" pattern="PDF" />#<policy domain="coder" rights="read|write" pattern="PDF" />#' /etc/ImageMagick-6/policy.xml || true
COPY runner.py /app/runner.py
ENV JOBS_DIR=/jobs PORT=8090
EXPOSE 8090
CMD ["python3", "/app/runner.py"]
