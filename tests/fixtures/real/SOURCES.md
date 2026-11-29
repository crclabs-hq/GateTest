# Real-artifact fixtures for pack-context engine tests

Trimmed copies of third-party artifacts (tests/pack-context-real-engines.test.js). Sources are the
public repositories named below, cloned 2026-11-29. Licences are those of the source repositories.

| Path | Source and how it was produced |
| --- | --- |
| sbom/nodegoat.cdx.json | `trivy fs --scanners vuln --format cyclonedx` (Trivy 0.76.2) on OWASP/NodeGoat package.json + package-lock.json; first 30 components and the 8 vulnerabilities that only touch them |
| sbom/saas-boilerplate.cdx.json | same command on ixartz/SaaS-Boilerplate, same trim |
| sarif/nodegoat.sarif.json | `gatetest --suite quick --sarif` on OWASP/NodeGoat; 6 error and 14 warning results, with their rules |
| iac/{s3,ec2,iam}.tf | bridgecrewio/terragoat terraform/aws; the only edit is a `# merjax:allow-secret` comment on the two lines of ec2.tf that hold the repository's published example AWS key pair |
| supply-chain/package.json, package-lock.json | OWASP/NodeGoat; lockfile trimmed to its first 31 package entries |
| env/.env.production | ixartz/SaaS-Boilerplate, unmodified |
| env/next-learn.env.example | vercel/next-learn dashboard/final-example/.env.example, unmodified |
| openapi/go-test-bench-swagger.yml | OWASP/go-test-bench cmd/go-swagger/swagger.yml, unmodified |
| ci/clean/.github/workflows/{ci,codeql,scorecard}.yml | expressjs/express, unmodified |
| ci/bad/.github/workflows/{build,pull_request}.yaml | bridgecrewio/terragoat, unmodified |
| pki/nodegoat-server.crt | OWASP/NodeGoat artifacts/cert/server.crt (public certificate only) |
| redactor/express-package.json | expressjs/express package.json, unmodified |
| model/hf-tiny-random-vit.safetensors | huggingface.co/hf-internal-testing/tiny-random-vit model.safetensors, unmodified |
| model/malicious.pkl, benign.pkl | written by CPython `pickle.dumps(protocol=2)`; malicious.pkl's `__reduce__` returns `(os.system, ('echo gatetest-fixture',))` and is never loaded or run |
| db/prisma-examples-express.schema.prisma | prisma/prisma-examples orm/express/prisma/schema.prisma, unmodified |

evidence-chain-verifier has no committed envelope: its test signs the real swagger file with a
throwaway key at run time and verifies the result.
