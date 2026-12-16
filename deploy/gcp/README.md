# Google Cloud Run Deployment

Starter Terraform configuration to deploy Pallattu Flags on Google Cloud Run.

## Quick Start

```sh
terraform init
terraform apply \
  -var="project_id=my-gcp-project" \
  -var="database_url=postgres://..." \
  -var="admin_token=your-secret-token"
```

Use Cloud SQL Auth Proxy or Private Service Connect for PostgreSQL in production and Secret Manager for sensitive environment variables.
