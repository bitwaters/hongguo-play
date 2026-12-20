FROM python:3.13-slim-bookworm
WORKDIR /app
RUN mkdir /stats && chown 65534:65534 /stats
COPY --chown=65534:65534 gateway.py .
USER 65534:65534
CMD ["python", "-IBu", "gateway.py"]
