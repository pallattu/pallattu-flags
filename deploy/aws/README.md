# AWS ECS Fargate Deployment

Starter Terraform configuration to run Pallattu Flags on AWS ECS Fargate behind an Application Load Balancer.

## Quick Start

```sh
terraform init
terraform apply \
  -var="vpc_id=vpc-..." \
  -var='public_subnet_ids=["subnet-...","subnet-..."]' \
  -var='private_subnet_ids=["subnet-...","subnet-..."]' \
  -var="database_url=postgres://..." \
  -var="admin_token=your-secret-token"
```

For production, attach an ACM TLS certificate and HTTPS listener on port 443 and store `DATABASE_URL` and `ADMIN_TOKEN` in AWS Secrets Manager.
