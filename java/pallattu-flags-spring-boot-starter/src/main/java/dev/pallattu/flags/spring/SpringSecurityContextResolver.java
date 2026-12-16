package dev.pallattu.flags.spring;

import dev.openfeature.sdk.EvaluationContext;
import dev.openfeature.sdk.ImmutableContext;
import dev.openfeature.sdk.Value;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;

/**
 * Extracts principal identity and roles from Spring Security into OpenFeature EvaluationContext.
 */
public class SpringSecurityContextResolver implements EvaluationContextResolver {

  @Override
  public EvaluationContext resolve() {
    Authentication auth = SecurityContextHolder.getContext().getAuthentication();
    if (auth == null || !auth.isAuthenticated()) {
      return new ImmutableContext();
    }
    String principal = auth.getName();
    List<Value> roles = new ArrayList<>();
    for (GrantedAuthority authority : auth.getAuthorities()) {
      roles.add(new Value(authority.getAuthority()));
    }
    Map<String, Value> attrs = new LinkedHashMap<>();
    attrs.put("authenticated", new Value(true));
    attrs.put("roles", new Value(roles));
    return new ImmutableContext(principal, attrs);
  }
}
