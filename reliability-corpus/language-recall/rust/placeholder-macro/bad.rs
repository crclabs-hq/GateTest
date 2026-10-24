pub fn authorize(token: &str) -> bool {
    // gatetest-expect: todo-macro
    todo!("verify the token signature")
}

pub fn upload(stream: Body) -> Result<(), Error> {
    // gatetest-expect: unimplemented
    unimplemented!("streaming uploads")
}
