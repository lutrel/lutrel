import { CardDescription, CardHeader, CardTitle } from "@repo/ui/components/Card";
import type { ReactNode } from "react";

export default function AuthCardHeader({
  title,
  description,
}: {
  title: string;
  description?: ReactNode;
}) {
  return (
    <CardHeader>
      <CardTitle>{title}</CardTitle>
      {description && <CardDescription>{description}</CardDescription>}
    </CardHeader>
  );
}
