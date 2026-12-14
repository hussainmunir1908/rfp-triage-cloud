variable "project" {
  type    = string
  default = "rfp-cloud"
}

variable "region" {
  type    = string
  default = "eu-north-1"
}

variable "aws_profile" {
  type    = string
  default = "cloudproj"
}

# --- switches, so the expensive parts can be removed without touching the data plane ---

variable "enable_cluster" {
  description = "EKS cluster and its node group (the main cost: about 2.4 USD/day plus nodes)."
  type        = bool
  default     = true
}

variable "enable_harbor" {
  description = "Harbor registry on a single EC2 instance (about 1 USD/day)."
  type        = bool
  default     = true
}

# --- EKS ---

variable "k8s_version" {
  type    = string
  default = "1.35"
}

variable "node_instance_types" {
  description = "This account is on the AWS free plan, which only allows free-tier-eligible types; two of them so spot capacity is easy to find."
  type        = list(string)
  default     = ["m7i-flex.large", "c7i-flex.large"]
}

variable "node_min" {
  type    = number
  default = 2
}

variable "node_max" {
  type    = number
  default = 6
}

variable "node_capacity_type" {
  description = "SPOT or ON_DEMAND."
  type        = string
  default     = "SPOT"
}

# --- Harbor ---

variable "harbor_version" {
  type    = string
  default = "v2.16.0"
}

variable "harbor_instance_type" {
  description = "This account is on the AWS free plan, which only allows free-tier-eligible types (m7i-flex.large has 8 GB, enough for Harbor plus Trivy)."
  type        = string
  default     = "m7i-flex.large"
}

variable "harbor_disk_gb" {
  type    = number
  default = 40
}

variable "letsencrypt_email" {
  description = "Contact address for the Let's Encrypt certificate. Leave empty to use a self-signed certificate."
  type        = string
  default     = ""
}

# --- data plane ---

variable "queue_max_receive" {
  description = "Deliveries before a message goes to the dead-letter queue."
  type        = number
  default     = 3
}

variable "queue_visibility_seconds" {
  type    = number
  default = 120
}
