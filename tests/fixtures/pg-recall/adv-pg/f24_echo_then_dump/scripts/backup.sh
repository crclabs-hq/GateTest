#!/bin/bash
echo "running pg_dump"
PGUSER=backup pg_dump mydb > /b/x.sql
