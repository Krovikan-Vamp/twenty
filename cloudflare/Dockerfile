# Twentyflare runtime image: the official Twenty image, unmodified, plus the
# Postgres, Redis and backup tooling it needs to live in one container.
# Upgrade Twenty by changing this tag; the entrypoint migrates the database.
FROM twentycrm/twenty:v2.75.3

USER root
# The Postgres major version is part of the data format: never change
# postgresql18 without a dump and restore (see README).
RUN apk add --no-cache bash postgresql18 postgresql18-contrib pgbackrest libeatmydata redis su-exec && \
    mkdir -p /data /run/postgresql && chown postgres:postgres /run/postgresql

COPY --chmod=755 container/ /twentyflare/

HEALTHCHECK NONE
ENTRYPOINT ["/twentyflare/entrypoint.sh"]
CMD []
