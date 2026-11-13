#!/bin/bash
set -e
pg_dump --username=backup mydb | gzip > /b/x.sql.gz
