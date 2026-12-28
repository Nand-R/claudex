.PHONY: test test-unit e2e ci

test: test-unit

test-unit:
	node --test test/

e2e:
	node e2e/run.js

ci: test e2e
