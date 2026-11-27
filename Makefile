.PHONY: demo-sovereign

DEMO_OUT ?= /tmp/gt-demo-out

demo-sovereign:
	GATETEST_AIRGAP=1 GATETEST_OFFLINE=1 GATETEST_NO_TELEMETRY=1 node demos/sovereign-100k/run-demo.js --out "$(DEMO_OUT)"
