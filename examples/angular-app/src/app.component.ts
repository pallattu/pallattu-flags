import { Component } from "@angular/core";
import {
  FeatureFlagDirective,
  injectBooleanFlag,
  injectFlagsClient,
  injectStringFlag,
} from "@pallattu/flags-angular";

@Component({
  selector: "app-root",
  standalone: true,
  imports: [FeatureFlagDirective],
  template: `
    <main>
      <h1>{{ banner() }}</h1>
      <p>Beta flag: {{ betaEnabled() }}</p>
      <section *featureFlag="'beta-portal'">
        <h2>Beta Portal Enabled</h2>
      </section>
      <button type="button" (click)="switchToEnterprise()">Switch Context</button>
    </main>
  `,
})
export class AppComponent {
  private readonly client = injectFlagsClient();
  readonly banner = injectStringFlag("welcome-copy", "Welcome");
  readonly betaEnabled = injectBooleanFlag("beta-portal", false);

  switchToEnterprise(): void {
    void this.client.setContext({ targetingKey: "user-123", plan: "enterprise" });
  }
}
