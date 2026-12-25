SHELL := /usr/bin/env bash
CTL := ./scripts/lifeos-ctl.sh

.DEFAULT_GOAL := help
.PHONY: help status test ci audit build sync deploy doctor readiness backup docs-status docs-stamp dev

help:
	@$(CTL) help

status:
	@$(CTL) status

test:
	@$(CTL) test

ci:
	@$(CTL) ci

audit:
	@$(CTL) audit

build:
	@$(CTL) build

sync:
	@$(CTL) sync

deploy:
	@$(CTL) deploy

doctor:
	@$(CTL) doctor

readiness:
	@$(CTL) readiness

backup:
	@$(CTL) backup

docs-status:
	@$(CTL) docs-status

docs-stamp:
	@$(CTL) docs-stamp

dev:
	@$(CTL) dev
