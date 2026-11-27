import { ProductPage, productMetadata } from "../ProductPage";

export const metadata = productMetadata("quick-scan");

export default function Page() {
  return <ProductPage slug="quick-scan" />;
}
