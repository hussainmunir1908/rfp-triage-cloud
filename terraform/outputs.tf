output "region" {
  value = var.region
}

output "bucket" {
  value = aws_s3_bucket.data.bucket
}

output "queue_url" {
  value = aws_sqs_queue.jobs.id
}

output "queue_arn" {
  value = aws_sqs_queue.jobs.arn
}

output "dlq_url" {
  value = aws_sqs_queue.dlq.id
}

output "jobs_table" {
  value = aws_dynamodb_table.jobs.name
}

output "cluster_name" {
  value = var.enable_cluster ? aws_eks_cluster.main[0].name : null
}

output "irsa_role_arns" {
  value = { for k, r in aws_iam_role.irsa : k => r.arn }
}

output "harbor_host" {
  value = var.enable_harbor ? local.harbor_host : null
}

output "harbor_instance_id" {
  value = var.enable_harbor ? aws_instance.harbor[0].id : null
}

output "harbor_admin_password_command" {
  description = "Run this to read the Harbor admin password (it is never printed by terraform)."
  value       = var.enable_harbor ? "aws ssm get-parameter --profile cloudproj --region ${var.region} --with-decryption --name ${aws_ssm_parameter.harbor_admin[0].name} --query Parameter.Value --output text" : null
}
