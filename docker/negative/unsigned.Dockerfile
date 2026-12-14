# Negative test: a perfectly clean image that CI never signed. The cluster must refuse it.
FROM alpine:3.22
RUN adduser -S -u 10001 app
USER 10001
CMD ["sleep", "3600"]
