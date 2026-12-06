package com.acme.orders;

import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.PostMapping;

@FeignClient(name = "payments-api")
public interface PaymentClient {
  @PostMapping("/payments")
  void charge(long amount);
}
