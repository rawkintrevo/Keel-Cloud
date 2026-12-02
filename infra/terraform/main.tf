resource "google_service_account" "functions" {
  account_id   = var.functions_service_account_id
  display_name = "Keel Cloud lifecycle Functions"
}

resource "google_service_account" "provisioner" {
  account_id   = var.provisioning_service_account_id
  display_name = "Keel Cloud Hub provisioner"
}

resource "google_project_iam_member" "functions_datastore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.functions.email}"
}

resource "google_project_iam_member" "functions_log_writer" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.functions.email}"
}

resource "google_project_iam_member" "functions_tasks_enqueuer" {
  project = var.project_id
  role    = "roles/cloudtasks.enqueuer"
  member  = "serviceAccount:${google_service_account.functions.email}"
}

resource "google_service_account_iam_member" "functions_impersonate_provisioner" {
  service_account_id = google_service_account.provisioner.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_service_account.functions.email}"
}

resource "google_project_iam_custom_role" "hub_provisioner" {
  role_id     = "keelHubProvisioner"
  title       = "Keel Hub provisioner"
  description = "Only the Compute permissions required to create and lifecycle managed Keel Hub resources."
  permissions = [
    "compute.addresses.create",
    "compute.addresses.get",
    "compute.addresses.use",
    "compute.disks.create",
    "compute.disks.get",
    "compute.disks.setLabels",
    "compute.disks.use",
    "compute.images.useReadOnly",
    "compute.instances.create",
    "compute.instances.get",
    "compute.instances.setDeletionProtection",
    "compute.instances.setLabels",
    "compute.instances.setMetadata",
    "compute.instances.setTags",
    "compute.instances.start",
    "compute.instances.stop",
    "compute.machineTypes.get",
    "compute.networks.get",
    "compute.networks.use",
    "compute.networks.useExternalIp",
    "compute.regionOperations.get",
    "compute.subnetworks.get",
    "compute.subnetworks.use",
    "compute.subnetworks.useExternalIp",
    "compute.zoneOperations.get",
  ]
}

resource "google_project_iam_member" "hub_provisioner" {
  project = var.project_id
  role    = google_project_iam_custom_role.hub_provisioner.name
  member  = "serviceAccount:${google_service_account.provisioner.email}"
}

resource "google_compute_network" "keel" {
  name                    = var.network_name
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "keel" {
  name          = "${var.network_name}-${var.region}"
  ip_cidr_range = "10.42.0.0/24"
  region        = var.region
  network       = google_compute_network.keel.id
}

resource "google_compute_firewall" "https" {
  name    = "${var.network_name}-https"
  network = google_compute_network.keel.name
  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["keel-hub"]
}

resource "google_compute_firewall" "ssh_iap" {
  name    = "${var.network_name}-iap-ssh"
  network = google_compute_network.keel.name
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["keel-hub", "keel-machine"]
}

resource "google_compute_address" "hub" {
  count  = var.enable_hub_resources ? 1 : 0
  name   = "${var.hub_instance_name}-ip"
  region = var.region
}

resource "google_compute_disk" "hub_data" {
  count = var.enable_hub_resources ? 1 : 0
  name  = var.hub_disk_name
  type  = "pd-balanced"
  zone  = var.zone
  size  = 30
  labels = {
    keel-cloud-managed   = "true"
    keel-cloud-workspace = var.workspace_id
    keel-cloud-hub       = var.hub_id
  }
  lifecycle { prevent_destroy = true }
}

resource "google_compute_instance" "hub" {
  count               = var.enable_hub_resources ? 1 : 0
  name                = var.hub_instance_name
  machine_type        = var.hub_machine_type
  zone                = var.zone
  tags                = ["keel-hub"]
  deletion_protection = true
  labels = {
    keel-cloud-managed   = "true"
    keel-cloud-workspace = var.workspace_id
    keel-cloud-hub       = var.hub_id
  }
  metadata = {
    enable-oslogin = "TRUE"
  }

  boot_disk {
    initialize_params {
      image = var.hub_image
    }
  }
  attached_disk { source = google_compute_disk.hub_data[0].id }
  network_interface {
    subnetwork = google_compute_subnetwork.keel.id
    access_config { nat_ip = google_compute_address.hub[0].address }
  }
  lifecycle { prevent_destroy = true }
}

resource "google_logging_metric" "failed_stop" {
  count  = var.enable_operational_alerts ? 1 : 0
  name   = "keel-failed-stop"
  filter = "jsonPayload.event=\"keel.lifecycle_job\" AND jsonPayload.command=\"stop\" AND jsonPayload.outcome=\"failed\""
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
}

resource "google_logging_metric" "needs_attention" {
  count  = var.enable_operational_alerts ? 1 : 0
  name   = "keel-needs-attention"
  filter = "jsonPayload.event=\"keel.needs_attention\""
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
}

resource "google_logging_metric" "resource_drift" {
  count  = var.enable_operational_alerts ? 1 : 0
  name   = "keel-resource-drift"
  filter = "jsonPayload.event=\"keel.resource_drift\""
  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
    unit        = "1"
  }
}

resource "google_monitoring_alert_policy" "failed_stop" {
  count        = var.enable_operational_alerts ? 1 : 0
  display_name = "Keel Cloud failed stop"
  combiner     = "OR"
  conditions {
    display_name = "A stop job failed"
    condition_threshold {
      filter          = "metric.type=\"logging.googleapis.com/user/keel-failed-stop\" resource.type=\"global\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }
  notification_channels = var.notification_channels
  alert_strategy { auto_close = "86400s" }
  user_labels = { managed_by = "keel-cloud" }
}

resource "google_monitoring_alert_policy" "needs_attention" {
  count        = var.enable_operational_alerts ? 1 : 0
  display_name = "Keel Cloud operation needs attention"
  combiner     = "OR"
  conditions {
    display_name = "A lifecycle job needs attention"
    condition_threshold {
      filter          = "metric.type=\"logging.googleapis.com/user/keel-needs-attention\" resource.type=\"global\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }
  notification_channels = var.notification_channels
  alert_strategy { auto_close = "86400s" }
  user_labels = { managed_by = "keel-cloud" }
}

resource "google_monitoring_alert_policy" "resource_drift" {
  count        = var.enable_operational_alerts ? 1 : 0
  display_name = "Keel Cloud managed resource drift"
  combiner     = "OR"
  conditions {
    display_name = "Managed Hub drift was observed"
    condition_threshold {
      filter          = "metric.type=\"logging.googleapis.com/user/keel-resource-drift\" resource.type=\"global\""
      duration        = "0s"
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }
  notification_channels = var.notification_channels
  alert_strategy { auto_close = "86400s" }
  user_labels = { managed_by = "keel-cloud" }
}
