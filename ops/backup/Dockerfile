FROM postgres:17-alpine
RUN apk add --no-cache age
COPY backup.sh /backup.sh
USER postgres
ENTRYPOINT ["/bin/sh", "/backup.sh"]
CMD ["schedule"]
