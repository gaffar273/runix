#!/usr/bin/env sh
# The AWS CLI against the e2e workflow's S3 server (runix-e2e-s3 on the network of the API and worker).
exec docker run --rm --network runix_internal \
  -e AWS_ACCESS_KEY_ID=e2eaccess -e AWS_SECRET_ACCESS_KEY=e2esecret-0123456789 -e AWS_DEFAULT_REGION=us-east-1 \
  amazon/aws-cli:latest --endpoint-url http://runix-e2e-s3:8333 "$@"
