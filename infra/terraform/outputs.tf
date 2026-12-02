output "hub_instance_name" {
  value = try(google_compute_instance.hub[0].name, null)
}
output "hub_static_ip" {
  value = try(google_compute_address.hub[0].address, null)
}
output "hub_zone" {
  value = var.zone
}
output "hub_disk_name" {
  value = try(google_compute_disk.hub_data[0].name, null)
}

output "functions_service_account" {
  value = google_service_account.functions.email
}

output "provisioning_service_account" {
  value = google_service_account.provisioner.email
}
