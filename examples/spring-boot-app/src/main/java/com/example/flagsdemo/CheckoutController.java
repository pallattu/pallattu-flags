package com.example.flagsdemo;

import dev.openfeature.sdk.Client;
import dev.openfeature.sdk.ImmutableContext;
import dev.openfeature.sdk.Value;
import dev.pallattu.flags.spring.FeatureGate;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CheckoutController {

  private final Client flags;

  public CheckoutController(Client flags) {
    this.flags = flags;
  }

  @GetMapping("/checkout")
  public Map<String, Object> checkout(
      @RequestParam(defaultValue = "user-1") String userId,
      @RequestParam(defaultValue = "free") String plan
  ) {
    ImmutableContext ctx = new ImmutableContext(userId, Map.of("plan", new Value(plan)));
    boolean newCheckout = flags.getBooleanValue("new-checkout", false, ctx);
    String banner = flags.getStringValue("banner-copy", "Checkout", ctx);
    return Map.of(
        "userId", userId,
        "plan", plan,
        "newCheckout", newCheckout,
        "banner", banner
    );
  }

  @GetMapping("/checkout/pro-only")
  @FeatureGate("new-checkout")
  public Map<String, String> proOnlyEndpoint() {
    return Map.of("status", "enabled");
  }
}
