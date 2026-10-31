async function f(stripe: any, email: string) {
  const cust = await stripe.customers.create({ email });
  await audit(cust);
  try {
    await charge(cust);
  } catch (e) {
    await stripe.customers.del(cust.id);
    throw e;
  }
}
