import { ProductPage, productMetadata } from "../ProductPage";

export const metadata = productMetadata("continuous");

export default function Page() {
  return <ProductPage slug="continuous" />;
}
