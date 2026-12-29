import {
  isOperatorCognitoAuthConfigured,
  isOperatorPasswordAuthEnabled,
} from "@/core/operator-auth";
import ConnectorLoginClient from "./ConnectorLoginClient";

export const dynamic = "force-dynamic";

export default function ConnectorLoginPage() {
  return (
    <ConnectorLoginClient
      canSignInWithCognito={isOperatorCognitoAuthConfigured()}
      canSignInWithPassword={isOperatorPasswordAuthEnabled()}
    />
  );
}
