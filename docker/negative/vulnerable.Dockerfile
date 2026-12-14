# Negative test: an end-of-life base image with many known vulnerabilities, never signed.
# Harbor's scan should flag it and its policy should refuse to serve it.
FROM alpine:3.12
RUN adduser -S -u 10001 app
USER 10001
CMD ["sleep", "3600"]
