variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "name_prefix" {
  type    = string
  default = "pallattu-flags"
}

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  type = list(string)
}

variable "private_subnet_ids" {
  type = list(string)
}

variable "container_image" {
  type    = string
  default = "ghcr.io/pallattu/pallattu-flags:0.1.0"
}

variable "cpu" {
  type    = string
  default = "256"
}

variable "memory" {
  type    = string
  default = "512"
}

variable "desired_count" {
  type    = number
  default = 1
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
