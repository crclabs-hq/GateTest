#!/bin/bash
pg_dump --schema-only -U backup mydb > /b/x.sql
