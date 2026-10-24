use std::cell::RefCell;

pub struct Log {
    entries: RefCell<Vec<String>>,
}

impl Log {
    pub fn record_twice(&self, m: &str) {
        {
            let mut first = self.entries.borrow_mut();
            first.push(m.to_string());
        }
        self.entries.borrow_mut().push(m.to_string());
    }
}
