#!/bin/bash
# API Gateway routes for the store checkout (served by cwf-actions-lambda).
# add-api-endpoint.sh creates one path level at a time, so parents come first;
# /api/positive-sum already exists. Idempotent.
# Afterwards deploy the API:
#   aws apigateway create-deployment --rest-api-id 0720au267k --stage-name prod --region us-west-2

set -e
cd "$(dirname "$0")"
L=cwf-actions-lambda

./add-api-endpoint.sh /api/positive-sum/checkout OPTIONS $L
./add-api-endpoint.sh /api/positive-sum/checkout/read OPTIONS $L
./add-api-endpoint.sh /api/positive-sum/checkout/read POST $L
./add-api-endpoint.sh /api/positive-sum/checkout/confirm OPTIONS $L
./add-api-endpoint.sh /api/positive-sum/checkout/confirm POST $L

./add-api-endpoint.sh /api/positive-sum/purchases OPTIONS $L
./add-api-endpoint.sh /api/positive-sum/purchases GET $L
./add-api-endpoint.sh "/api/positive-sum/purchases/{id}" OPTIONS $L
./add-api-endpoint.sh "/api/positive-sum/purchases/{id}/undo" OPTIONS $L
./add-api-endpoint.sh "/api/positive-sum/purchases/{id}/undo" POST $L
