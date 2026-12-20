# Harbor on a single EC2 instance: registry + Trivy scanner + cosign signature support.
# No SSH key and no port 22: administer through SSM Session Manager.

locals {
  harbor_count = var.enable_harbor ? 1 : 0
}

data "aws_ssm_parameter" "ubuntu" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

resource "random_password" "harbor_admin" {
  length  = 24
  special = false
}

resource "aws_ssm_parameter" "harbor_admin" {
  count = local.harbor_count
  name  = "/${local.name}/harbor/admin-password"
  type  = "SecureString"
  value = random_password.harbor_admin.result
}

resource "aws_eip" "harbor" {
  count  = local.harbor_count
  domain = "vpc"
  tags   = { Name = "${local.name}-harbor" }
}

locals {
  # sslip.io resolves "1-2-3-4.sslip.io" to 1.2.3.4, which lets Let's Encrypt issue a real certificate without owning a domain.
  harbor_host = var.enable_harbor ? "${replace(aws_eip.harbor[0].public_ip, ".", "-")}.sslip.io" : ""
}

resource "aws_security_group" "harbor" {
  count       = local.harbor_count
  name        = "${local.name}-harbor"
  description = "Harbor registry: HTTPS for CI and the cluster and HTTP for certificate issuance"
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "HTTPS (registry, UI, API)"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  ingress {
    description = "HTTP (certificate challenge, redirects to HTTPS)"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

data "aws_iam_policy_document" "harbor_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "harbor" {
  count              = local.harbor_count
  name               = "${local.name}-harbor"
  assume_role_policy = data.aws_iam_policy_document.harbor_assume.json
}

resource "aws_iam_role_policy_attachment" "harbor_ssm" {
  count      = local.harbor_count
  role       = aws_iam_role.harbor[0].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "harbor_param" {
  count = local.harbor_count
  name  = "read-admin-password"
  role  = aws_iam_role.harbor[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["ssm:GetParameter"]
      Resource = aws_ssm_parameter.harbor_admin[0].arn
    }]
  })
}

resource "aws_iam_instance_profile" "harbor" {
  count = local.harbor_count
  name  = "${local.name}-harbor"
  role  = aws_iam_role.harbor[0].name
}

resource "aws_instance" "harbor" {
  count                  = local.harbor_count
  ami                    = data.aws_ssm_parameter.ubuntu.value
  instance_type          = var.harbor_instance_type
  subnet_id              = aws_subnet.public[0].id
  vpc_security_group_ids = [aws_security_group.harbor[0].id]
  iam_instance_profile   = aws_iam_instance_profile.harbor[0].name

  metadata_options {
    http_tokens                 = "required" # IMDSv2 only
    http_put_response_hop_limit = 2
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = var.harbor_disk_gb
    encrypted   = true
  }

  user_data = templatefile("${path.module}/harbor-userdata.sh.tftpl", {
    harbor_host    = local.harbor_host
    harbor_version = var.harbor_version
    email          = var.letsencrypt_email
    eip            = aws_eip.harbor[0].public_ip
    password_param = aws_ssm_parameter.harbor_admin[0].name
    region         = var.region
  })
  user_data_replace_on_change = true

  # The Ubuntu image id comes from a public SSM parameter that moves whenever a newer image is
  # published. Without this, an unrelated apply would destroy and rebuild the registry (and every
  # image stored in it). Update the OS in place instead.
  lifecycle {
    ignore_changes = [ami]
  }

  tags = { Name = "${local.name}-harbor" }
}

resource "aws_eip_association" "harbor" {
  count         = local.harbor_count
  instance_id   = aws_instance.harbor[0].id
  allocation_id = aws_eip.harbor[0].id
}
