variable "project_id" {
  type = string
}

variable "region" {
  type    = string
  default = "us-central1"
}

variable "service_name" {
  type    = string
  default = "pallattu-flags"
}

variable "container_image" {
  type    = string
  default = "ghcr.io/pallattu/pallattu-flags:0.1.0"
}

variable "min_instances" {
  type    = number
  default = 0
}

variable "max_instances" {
  type    = number
  default = 5
}

variable "storage_type" {
  type    = string
  default = "postgres"
}

variable "database_url" {
  type      = string
  sensitive = true
}

variable "admin_token" {
  type      = string
  sensitive = true
}

variable "allow_unauthenticated" {
  type    = bool
  default = true
}
