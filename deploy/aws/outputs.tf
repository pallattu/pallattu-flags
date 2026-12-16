output "alb_dns_name" {
  description = "Public DNS name of the Pallattu Flags Application Load Balancer"
  value       = aws_lb.flags.dns_name
}

output "ecs_cluster_name" {
  value = aws_ecs_cluster.flags.name
}
