# Run from the repo root; go.work wires both modules.

HUB      := ./apps/hub/...
PROTOCOL := ./packages/protocol/...

.PHONY: all build test test-race vet fmt tidy migrate help

all: fmt vet test

## build: compile both modules
build:
	go build $(HUB)
	go build $(PROTOCOL)

## test: run all unit tests in both modules
test:
	go test $(HUB)
	go test $(PROTOCOL)

## test-race: run tests with the race detector (requires CGO + a C compiler)
test-race:
	go test -race -count=1 $(HUB)
	go test -race -count=1 $(PROTOCOL)

## vet: run go vet on both modules
vet:
	go vet $(HUB)
	go vet $(PROTOCOL)

## fmt: format all Go sources
fmt:
	gofmt -w apps packages

## tidy: tidy module dependencies
tidy:
	cd apps/hub && go mod tidy
	cd packages/protocol && go mod tidy

## migrate: start the Hub and apply migrations (requires DATABASE_URL)
migrate:
	go run ./apps/hub/cmd/superlink-hub

## help: list targets
help:
	@echo Targets: build test test-race vet fmt tidy migrate
