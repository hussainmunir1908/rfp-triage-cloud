# The event-driven core: S3 -> SQS -> (workers) -> DynamoDB. Costs next to nothing when idle.

data "aws_caller_identity" "me" {}

locals {
  name   = var.project
  bucket = "${var.project}-${data.aws_caller_identity.me.account_id}-${var.region}"
}

# ---------------- S3 ----------------

resource "aws_s3_bucket" "data" {
  bucket        = local.bucket
  force_destroy = true # lets `terraform destroy` clean up without manual emptying
}

resource "aws_s3_bucket_public_access_block" "data" {
  bucket                  = aws_s3_bucket.data.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "data" {
  bucket = aws_s3_bucket.data.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "data" {
  bucket = aws_s3_bucket.data.id

  rule {
    id     = "expire-uploads-and-results"
    status = "Enabled"
    filter {}
    expiration { days = 7 }
  }
}

# ---------------- SQS ----------------

resource "aws_sqs_queue" "dlq" {
  name                      = "${local.name}-jobs-dlq"
  message_retention_seconds = 14 * 24 * 3600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "jobs" {
  name                       = "${local.name}-jobs"
  visibility_timeout_seconds = var.queue_visibility_seconds
  receive_wait_time_seconds  = 20
  message_retention_seconds  = 24 * 3600
  sqs_managed_sse_enabled    = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = var.queue_max_receive
  })
}

# Only this bucket may publish to the queue.
data "aws_iam_policy_document" "queue_from_s3" {
  statement {
    sid       = "AllowS3Notifications"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.jobs.arn]
    principals {
      type        = "Service"
      identifiers = ["s3.amazonaws.com"]
    }
    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [aws_s3_bucket.data.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.me.account_id]
    }
  }
}

resource "aws_sqs_queue_policy" "jobs" {
  queue_url = aws_sqs_queue.jobs.id
  policy    = data.aws_iam_policy_document.queue_from_s3.json
}

# The event that makes the system event-driven: a new object under uploads/ becomes a queue message.
resource "aws_s3_bucket_notification" "uploads" {
  bucket = aws_s3_bucket.data.id

  queue {
    queue_arn     = aws_sqs_queue.jobs.arn
    events        = ["s3:ObjectCreated:*"]
    filter_prefix = "uploads/"
    filter_suffix = ".json"
  }

  depends_on = [aws_sqs_queue_policy.jobs]
}

# ---------------- DynamoDB ----------------

resource "aws_dynamodb_table" "jobs" {
  name         = "${local.name}-jobs"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "jobId"

  attribute {
    name = "jobId"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }
}
