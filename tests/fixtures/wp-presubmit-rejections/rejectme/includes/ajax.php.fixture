<?php
function rejectme_ajax_delete() {
	global $wpdb;
	$wpdb->query( "DELETE FROM {$wpdb->posts} WHERE ID = " . $_POST['id'] );
}
add_action( 'wp_ajax_nopriv_rejectme_delete', 'rejectme_ajax_delete' );
