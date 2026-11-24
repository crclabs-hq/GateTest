import { ProductPage, productMetadata } from "../ProductPage";

export const metadata = productMetadata("scan-and-fix");

export default function Page() {
  return <ProductPage slug="scan-and-fix" />;
}
