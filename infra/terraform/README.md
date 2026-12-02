# Terraform prerequisites and adoptable VM

This module is intentionally separate from the application-owned provisioning saga. It creates the shared dedicated VPC/subnet, restricted IAP SSH and HTTPS ingress, and the separate Functions/provisioning identities. Set `enable_hub_resources = true` only for an explicitly selected disposable/adoptable VM; the default is `false`, so establishing the shared prerequisites does not create a billable VM, disk or static address. It does not create Firebase resources, DNS records or Keel accounts.

```bash
terraform init
cp terraform.tfvars.example terraform.tfvars
# edit terraform.tfvars with a real managed project, region, zone and placeholder Hub IDs
# leave enable_hub_resources=false while applying shared prerequisites
terraform fmt -check
terraform plan -out=tfplan
terraform apply tfplan
```

Before apply, verify the billing project, quota, DNS ownership and IAM scope. No monthly budget alert is configured by owner decision. Operational alert metrics/policies are opt-in with `enable_operational_alerts`; supply Cloud Monitoring notification channel resource names when delivery is required. After a disposable VM is actually configured with the upstream Hub, use the admin adoption CLI to create the normal workspace-scoped Hub record. Do not have Terraform and the application saga manage the same resource at the same time.

The example firewall allows only TCP 80/443 publicly and SSH through IAP's source range. Raw Hub port 8790 is not opened. Add the persistent disk mount and fail-closed Keel service setup using the guest runbook before claiming readiness.
