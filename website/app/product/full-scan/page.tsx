import { ProductPage, productMetadata } from "../ProductPage";

export const metadata = productMetadata("full-scan");

export default function Page() {
  return <ProductPage slug="full-scan" />;
}
