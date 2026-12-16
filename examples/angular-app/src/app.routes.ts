import type { Routes } from "@angular/router";
import { createFeatureFlagGuard } from "@pallattu/flags-angular";
import { AppComponent } from "./app.component.js";

export const routes: Routes = [
  { path: "", component: AppComponent },
  {
    path: "beta",
    component: AppComponent,
    canActivate: [createFeatureFlagGuard("beta-portal", { redirectTo: "/" })],
  },
];
