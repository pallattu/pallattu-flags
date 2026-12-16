output "service_url" {
  description = "Cloud Run HTTPS URL for Pallattu Flags"
  value       = google_cloud_run_v2_service.flags.uri
}
