import { ProductPage, productMetadata } from "../ProductPage";

export const metadata = productMetadata("forensic");

export default function Page() {
  return <ProductPage slug="forensic" />;
}
