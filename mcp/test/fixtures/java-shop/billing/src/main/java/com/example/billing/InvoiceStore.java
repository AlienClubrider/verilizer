package com.example.billing;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.model.PutObjectRequest;

@Component
public class InvoiceStore {
  private final S3Client s3;

  @Value("${billing.invoice-bucket}")
  private String bucket;

  public InvoiceStore(S3Client s3) {
    this.s3 = s3;
  }

  public void save(String body) {
    s3.putObject(PutObjectRequest.builder().bucket(bucket).key("invoice.json").build(), RequestBody.fromString(body));
  }
}
