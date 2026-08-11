#!/usr/bin/sh

pwd

cargo fmt

prettier --write .

git commit -a -m "$*"