class P {
  async go(a: string) {
    const bucket = await this.s3.createBucket(a);
    await this.tag(bucket);
    try { await this.upload(bucket); }
    catch (e) { await this.s3.deleteBucket(bucket); throw e; }
  }
}
