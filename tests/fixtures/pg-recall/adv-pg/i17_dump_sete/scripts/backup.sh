#!/bin/bash
set -euo pipefail
pg_dump -U backup mydb > /b/x.sql
