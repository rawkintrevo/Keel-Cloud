variable "project_id" {
  type = string
}
variable "region" {
  type = string
}
variable "zone" {
  type = string
}
variable "network_name" {
  type    = string
  default = "keel-cloud"
}
variable "hub_hostname" {
  type = string
}
variable "workspace_id" {
  type = string
}
variable "hub_id" {
  type = string
}
variable "hub_instance_name" {
  type = string
}
variable "hub_disk_name" {
  type = string
}
variable "hub_image" {
  type    = string
  default = "projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64"
}
variable "hub_machine_type" {
  type    = string
  default = "e2-small"
}

variable "enable_hub_resources" {
  type        = bool
  description = "Create the optional adoptable VM, disk and static address. Keep false while establishing shared prerequisites."
  default     = false
}

variable "functions_service_account_id" {
  type    = string
  default = "keel-functions"
}

variable "provisioning_service_account_id" {
  type    = string
  default = "keel-provisioner"
}

variable "enable_operational_alerts" {
  type        = bool
  description = "Create Cloud Logging metrics and Monitoring policies for failed stops, stale jobs and managed-resource drift."
  default     = false
}

variable "notification_channels" {
  type        = list(string)
  description = "Optional Cloud Monitoring notification channel resource names for operational alerts; leave empty to review alerts in Cloud Monitoring only."
  default     = []
}
